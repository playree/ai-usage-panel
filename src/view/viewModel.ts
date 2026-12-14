import { PROVIDERS, type Provider, type ProviderState, type UsageWindow } from '../model';
import { MIN_CLAUDE_VERSION } from '../providers/claude/parse';
import type { UsageView } from '../services/usageManager';
import { DEFAULT_STALE_AFTER_MS, type Translate } from '../time';
import type { CardModel, NoticeModel, PanelModel, WindowModel } from './protocol';

/*
 * What the panel and the status bar show of the provider states, with the strings translated by the given function
 * (vscode.l10n.t in the extension). It does not depend on the VS Code API.
 */

export const PROVIDER_TITLES: Readonly<Record<Provider, string>> = { claude: 'Claude', codex: 'Codex' };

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
        durationMinutes: kind === 'fiveHour' ? 300 : 10_080,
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

/** Why the provider cannot show current values, or null when nothing needs saying. */
export function providerNotice(provider: Provider, state: ProviderState, t: Translate): NoticeModel | null {
  const detail = state.error ?? '';
  const guide = { action: 'guide', actionLabel: t('Show details') } as const;
  if (state.autoRefreshStopped === true) {
    return {
      kind: 'stopped',
      label: t('Automatic refresh stopped'),
      message: t('The last check could not confirm that reading the usage used none of it. Refresh to check again and resume.'),
      detail,
      action: 'refresh',
      actionLabel: t('Refresh to resume'),
    };
  }
  switch (state.status) {
    case 'notConfigured':
      return {
        kind: 'notConfigured',
        label: t('CLI not found'),
        message:
          provider === 'claude' ? t('The Claude Code CLI (claude) was not found.') : t('The Codex CLI (codex) was not found.'),
        detail,
        ...guide,
      };
    case 'unauthenticated':
      return {
        kind: 'unauthenticated',
        label: t('Not signed in'),
        message: provider === 'claude' ? t('Claude Code is not signed in.') : t('Codex is not signed in.'),
        detail,
        ...guide,
      };
    case 'unsupported':
      return {
        kind: 'unsupported',
        label: t('No usage limits'),
        message:
          provider === 'claude'
            ? t(
                'Usage limits need a Claude subscription sign-in (not an API key or a cloud provider) and Claude Code CLI {0} or later.',
                MIN_CLAUDE_VERSION.join('.'),
              )
            : t('Usage limits are only available when Codex is signed in with ChatGPT.'),
        detail,
        ...guide,
      };
    case 'error':
      return { kind: 'error', label: t('Error'), message: t('Could not read the usage.'), detail, ...guide };
    default:
      return null;
  }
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
    notice: providerNotice(provider, state, t),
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
  '{0}% left',
  'Resets in {0}',
  'Resets at {0}',
  'Reset time unknown',
  'Awaiting refresh',
  'The reset time has passed. The new value is shown after the next refresh.',
  'Unknown',
  'Last updated: {0}',
  'Not read yet',
  'Stale',
  'These values are older than {0} minutes.',
  'Refreshing…',
  'Remaining',
];

/** The translations of WEBVIEW_MESSAGES. The placeholders are left for the webview to fill. */
export function buildStrings(t: Translate): Record<string, string> {
  return Object.fromEntries(WEBVIEW_MESSAGES.map((message) => [message, t(message)]));
}

export function buildPanelModel(
  view: UsageView,
  t: Translate,
  language: string,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
): PanelModel {
  return {
    cards: PROVIDERS.map((provider) => buildCard(provider, view, t)),
    staleAfterMs,
    language,
    strings: buildStrings(t),
  };
}
