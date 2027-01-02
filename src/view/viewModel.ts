import {
  FIVE_HOUR_MINUTES,
  PROVIDER_TITLES,
  PROVIDERS,
  WEEKLY_MINUTES,
  type Provider,
  type ProviderIssue,
  type ProviderState,
  type UsageWindow,
} from '../model';
import { MIN_AGY_VERSION } from '../providers/antigravity/parse';
import { MIN_CLAUDE_VERSION } from '../providers/claude/parse';
import type { UsageView } from '../services/usageManager';
import { DEFAULT_PERCENT_DISPLAY, DEFAULT_STALE_AFTER_MS, type PercentDisplay, type Translate } from '../time';
import type {
  CardModel,
  NoticeAction,
  NoticeActionModel,
  NoticeKind,
  NoticeModel,
  PanelModel,
  WelcomeModel,
  WindowModel,
} from './protocol';

/*
 * What the panel and the status bar show of the provider states, with the strings translated by the given function
 * (vscode.l10n.t in the extension). It does not depend on the VS Code API.
 */

/** The label of a window, such as "5-hour limit" or "Spark · Weekly limit". */
export function windowLabel(window: UsageWindow, t: Translate): string {
  const kind =
    window.kind === 'fiveHour'
      ? t('5-hour limit')
      : window.kind === 'weekly'
        ? t('Weekly limit')
        : window.durationMinutes !== null
          ? t('{0}-minute limit', window.durationMinutes)
          : null;
  if (window.bucket === null) return kind ?? t('Other limit');
  const name = window.bucket.name ?? window.bucket.id;
  return kind === null ? name : `${name} · ${kind}`;
}

/** The main 5-hour or weekly window of a state, if it has one. */
export function mainWindow(state: ProviderState, kind: 'fiveHour' | 'weekly'): UsageWindow | null {
  return state.snapshot?.windows.find((window) => window.bucket === null && window.kind === kind) ?? null;
}

/**
 * The windows to show: the main 5-hour and weekly windows always (unknown when they were not read), then every other
 * window on its own row, never added to the main ones.
 */
export function displayWindows(provider: Provider, state: ProviderState): UsageWindow[] {
  const main = (['fiveHour', 'weekly'] as const).map(
    (kind): UsageWindow =>
      mainWindow(state, kind) ?? {
        id: `${provider}:${kind}`,
        kind,
        bucket: null,
        durationMinutes: kind === 'fiveHour' ? FIVE_HOUR_MINUTES : WEEKLY_MINUTES,
        usedPercent: null,
        resetsAtMs: null,
      },
  );
  // A second main window of the same kind (never sent so far) is not shown as a row of its own.
  const others = (state.snapshot?.windows ?? []).filter(
    (window) => !main.includes(window) && (window.bucket !== null || window.kind === 'other'),
  );
  return [...main, ...others];
}

type VersionIssue = 'claudeUnsupportedVersion' | 'antigravityUnsupportedVersion';

const ISSUE_MESSAGES: Record<Exclude<ProviderIssue, VersionIssue>, string> = {
  claudeVersionRead: 'Could not read the Claude Code CLI version.',
  claudeVerification: 'Could not confirm that /usage ran locally without consuming the usage limits.',
  claudeCommandError: 'Claude Code reported an error while running /usage.',
  claudeAuthStatus: 'Could not read the Claude Code sign-in status.',
  claudeMissingReport: 'Claude Code did not return a usage report.',
  claudeInvalidReport: 'Could not read the usage report from Claude Code.',
  claudeBusy: 'Another VS Code window is still reading the Claude usage.',
  antigravityVersionRead: 'Could not read the Antigravity CLI version.',
  antigravityVerification: 'Could not confirm that agy usage ran without consuming the usage limits.',
  antigravityReadFailed: 'The Antigravity CLI did not return the usage. Check the network connection, then refresh.',
  antigravityTimeout: 'The Antigravity CLI did not respond in time.',
  antigravityInvalidReport: 'Could not read the usage report from the Antigravity CLI.',
  antigravityBusy: 'Another VS Code window is still reading the Antigravity usage.',
  cliStart: 'Could not start the CLI.',
  cliNotFound: 'The CLI was not found on PATH. If you have just installed it, quit VS Code completely and start it again.',
  cliSettingNotRunnable: 'The file in the executablePath setting cannot be run.',
  cliScriptShim: 'Only a script shim (.cmd) was found, which is not supported yet. Set executablePath to the .exe file.',
  noWorkDirectory: 'Could not prepare a working directory outside the workspace.',
  'codex-timeout': 'The Codex CLI did not respond in time.',
  'codex-closed': 'The connection to the Codex CLI closed during the refresh.',
  'codex-protocol': 'The Codex CLI returned an unreadable response.',
  'codex-rpcError': 'The Codex CLI returned an error.',
};

/** What the notices say about each service, in English: the source strings of l10n/bundle.l10n.ja.json. */
type ProviderMessages = {
  install: string;
  unavailable: string;
  /** How to sign in, and the command to run for it. */
  signIn: { message: string; command: string };
  /** Signed in in a way that has no usage limits. Null when the CLI does not tell such a sign-in apart. */
  noLimits: { message: string; command: string | null } | null;
};

const PROVIDER_MESSAGES: Readonly<Record<Provider, ProviderMessages>> = {
  claude: {
    install: 'Install the Claude Code CLI, or set aiUsagePanel.claude.executablePath to its path. The Claude Code extension for VS Code alone is not enough: the claude command is needed.',
    unavailable: 'Could not use the Claude Code CLI (claude).',
    signIn: {
      message: 'Claude Code is not signed in. Run claude in a terminal, sign in with your Claude account, then refresh.',
      command: 'claude',
    },
    noLimits: {
      message: 'Usage limits are only available when Claude Code is signed in with a Claude subscription (such as Pro or Max). Signed in with an API key or through a third-party provider such as Amazon Bedrock or Google Vertex AI, no limits are shown.',
      command: null,
    },
  },
  codex: {
    install: 'Install the Codex CLI, or set aiUsagePanel.codex.executablePath to its path.',
    unavailable: 'Could not use the Codex CLI (codex).',
    signIn: {
      message: 'Codex is not signed in. Run codex login in a terminal, sign in with ChatGPT, then refresh.',
      command: 'codex login',
    },
    noLimits: {
      message: 'Usage limits are only available when Codex is signed in with ChatGPT. Signed in with an API key, no limits are shown. To sign in with ChatGPT, run codex login in a terminal.',
      command: 'codex login',
    },
  },
  antigravity: {
    install: 'Install the Antigravity CLI (agy), or set aiUsagePanel.antigravity.executablePath to its path.',
    unavailable: 'Could not use the Antigravity CLI (agy).',
    signIn: {
      message: 'The Antigravity CLI is not signed in. Run agy login in a terminal, sign in with your Google account, then refresh. A Gemini API key has no usage limits to show.',
      command: 'agy login',
    },
    noLimits: null,
  },
};

const UNSUPPORTED_VERSIONS: Readonly<Record<VersionIssue, { message: string; minimum: string; command: string }>> = {
  claudeUnsupportedVersion: {
    message: 'Update the Claude Code CLI to version {0} or later, for example with claude update.',
    minimum: MIN_CLAUDE_VERSION.join('.'),
    command: 'claude update',
  },
  antigravityUnsupportedVersion: {
    message: 'Update the Antigravity CLI to version {0} or later, for example with agy update.',
    minimum: MIN_AGY_VERSION.join('.'),
    command: 'agy update',
  },
};

function isVersionIssue(issue: ProviderIssue): issue is VersionIssue {
  return Object.hasOwn(UNSUPPORTED_VERSIONS, issue);
}

const SETTING_ISSUES: ReadonlySet<ProviderIssue> = new Set(['cliSettingNotRunnable', 'cliScriptShim']);

/** The buttons of a notice, in the order shown. */
function actions(t: Translate, ...names: NoticeAction[]): NoticeActionModel[] {
  const labels: Record<NoticeAction, string> = {
    refresh: t('Refresh'),
    install: t('Installation guide'),
    executablePath: t('Set the path'),
    diagnostics: t('Show log'),
  };
  return names.map((action) => ({ action, label: labels[action] }));
}

function notice(
  kind: NoticeKind,
  label: string,
  message: string,
  detail: string,
  command: string | null,
  buttons: NoticeActionModel[],
): NoticeModel {
  return { kind, label, message, detail, command, actions: buttons };
}

/** What a CLI that cannot be used needs: installing, the path setting, or a look at the log. */
function notConfiguredNotice(provider: Provider, state: ProviderState, detail: string, t: Translate): NoticeModel {
  if (state.issue === 'cliNotFound') {
    return notice(
      'notConfigured',
      t('CLI not found'),
      t(PROVIDER_MESSAGES[provider].install),
      detail,
      null,
      actions(t, 'install', 'executablePath', 'refresh', 'diagnostics'),
    );
  }
  return notice(
    'notConfigured',
    t('CLI unavailable'),
    // Not only a missing CLI: the detail tells the cause (see ProviderIssue).
    t(PROVIDER_MESSAGES[provider].unavailable),
    detail,
    null,
    state.issue !== undefined && SETTING_ISSUES.has(state.issue)
      ? actions(t, 'executablePath', 'refresh', 'diagnostics')
      : actions(t, 'refresh', 'diagnostics'),
  );
}

function statusNotice(provider: Provider, state: ProviderState, t: Translate): NoticeModel | null {
  if (state.issue !== undefined && isVersionIssue(state.issue)) {
    const { message, minimum, command } = UNSUPPORTED_VERSIONS[state.issue];
    return notice(
      'unsupported',
      t('Unsupported CLI version'),
      t(message, minimum),
      '',
      command,
      actions(t, 'install', 'refresh', 'diagnostics'),
    );
  }
  const detail = state.issue === undefined ? '' : t(ISSUE_MESSAGES[state.issue]);
  const { signIn, noLimits } = PROVIDER_MESSAGES[provider];
  switch (state.status) {
    case 'notConfigured':
      return notConfiguredNotice(provider, state, detail, t);
    case 'unauthenticated':
      return notice('unauthenticated', t('Not signed in'), t(signIn.message), detail, signIn.command, actions(t, 'refresh', 'diagnostics'));
    case 'unsupported':
      return notice(
        'unsupported',
        t('No usage limits'),
        t(noLimits?.message ?? 'Could not read the usage.'),
        detail,
        noLimits?.command ?? null,
        actions(t, 'refresh', 'diagnostics'),
      );
    case 'error':
      return notice('error', t('Error'), t('Could not read the usage.'), detail, null, actions(t, 'refresh', 'diagnostics'));
    default:
      return null;
  }
}

/**
 * Shows the current failure alongside the automatic refresh state when both apply. A stopped automatic refresh is told
 * only while the usage is refreshed automatically.
 */
export function providerNotices(provider: Provider, state: ProviderState, t: Translate, automatic = true): NoticeModel[] {
  const status = statusNotice(provider, state, t);
  const notices = status === null ? [] : [status];
  if (automatic && state.autoRefreshStopped === true) {
    notices.push({
      kind: 'stopped',
      label: t('Automatic refresh stopped'),
      message: t('The automatic refresh was stopped because it could not be confirmed that reading the usage did not use the limits. A manual refresh checks again and resumes it.'),
      detail: '',
      command: null,
      actions: [{ action: 'refresh', label: t('Refresh to resume') }, ...actions(t, 'diagnostics')],
    });
  }
  return notices;
}

export function buildCard(provider: Provider, view: UsageView, t: Translate): CardModel {
  const state = view.states[provider];
  return {
    provider,
    title: PROVIDER_TITLES[provider],
    windows: displayWindows(provider, state).map(
      (window): WindowModel => ({
        id: window.id,
        label: windowLabel(window, t),
        usedPercent: window.usedPercent,
        resetsAtMs: window.resetsAtMs,
      }),
    ),
    observedAtMs: state.snapshot?.observedAtMs ?? null,
    refreshing: view.refreshing[provider],
    notices: providerNotices(provider, state, t, view.automatic),
  };
}

/**
 * The English messages the webview translates itself, as it updates every second: those of src/time.ts and of the
 * rows. Every one has a Japanese entry in l10n/bundle.l10n.ja.json.
 */
export const WEBVIEW_MESSAGES: readonly string[] = [
  '{0}d {1}h',
  '{0}h {1}m',
  '{0}m',
  'just now',
  '{0}m ago',
  '{0}h ago',
  '{0}d ago',
  '{0}% used',
  '{0}% left',
  'Resets in {0}',
  'Resets at {0}',
  'Reset at {0}',
  'Reset time unknown',
  'Awaiting refresh',
  'The reset time has passed. The new value is shown after the next refresh.',
  'Unknown',
  'Last updated: {0}',
  'Not read yet',
  'Stale',
  'These values are older than {0} minutes.',
  'Refreshing…',
  'Used',
  'Remaining',
];

/** The translations of WEBVIEW_MESSAGES. The placeholders are left for the webview to fill. */
export function buildStrings(t: Translate): Record<string, string> {
  return Object.fromEntries(WEBVIEW_MESSAGES.map((message) => [message, t(message)]));
}

/** The block above the cards, or in their place when no provider is on. */
export function buildWelcome(view: UsageView, t: Translate): WelcomeModel | null {
  const enabled = PROVIDERS.filter((provider) => view.enabled[provider]);
  if (enabled.length === 0) {
    return {
      kind: 'noneEnabled',
      title: t('Every service is turned off'),
      message: t('Turn on aiUsagePanel.claude.enabled, aiUsagePanel.codex.enabled or aiUsagePanel.antigravity.enabled in the settings to show the usage.'),
      button: { action: 'openSettings', label: t('Open Settings') },
    };
  }
  if (enabled.every((provider) => view.states[provider].status === 'notConfigured')) {
    return {
      kind: 'setup',
      title: t('Set up a CLI to get started'),
      message: t('AI Usage Panel reads the usage limits with the CLI of each service, using the sign-in you already have. Install the CLI of a service that is turned on and sign in with it: each card below tells what is missing.'),
      button: null,
    };
  }
  const neverRead = (provider: Provider): boolean => {
    const state = view.states[provider];
    return state.status === 'unknown' && state.snapshot === null && state.lastAttemptAtMs === null && !view.refreshing[provider];
  };
  if (!view.automatic && enabled.every(neverRead)) {
    return {
      kind: 'notRead',
      title: t('The usage has not been read yet'),
      message: t('The usage is read only when you refresh it. To read it automatically, set aiUsagePanel.refreshMode to auto in the settings.'),
      button: { action: 'refreshAll', label: t('Refresh') },
    };
  }
  return null;
}

export function buildPanelModel(
  view: UsageView,
  t: Translate,
  language: string,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  percentDisplay: PercentDisplay = DEFAULT_PERCENT_DISPLAY,
): PanelModel {
  return {
    cards: PROVIDERS.filter((provider) => view.enabled[provider]).map((provider) => buildCard(provider, view, t)),
    welcome: buildWelcome(view, t),
    staleAfterMs,
    percentDisplay,
    language,
    strings: buildStrings(t),
  };
}
