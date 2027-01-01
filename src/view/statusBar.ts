import { PROVIDER_TITLES, PROVIDERS, type Provider, type ProviderState, type UsageWindow } from '../model';
import type { UsageView } from '../services/usageManager';
import {
  DEFAULT_PERCENT_DISPLAY,
  DEFAULT_STALE_AFTER_MS,
  describeWindow,
  displayedPercent,
  formatDuration,
  formatRelative,
  isStale,
  percentMessage,
  type PercentDisplay,
  type Translate,
} from '../time';
import { displayWindows, mainWindow, providerNotices, windowLabel } from './viewModel';

/*
 * The text and the tooltip of the status bar item, such as "Claude:[ 22% / 58% ] Codex:[ 36% / 15% ]" (the 5-hour and the
 * weekly limit used, or left as `aiUsagePanel.percentDisplay` says). It does not depend on the VS Code API.
 */

/** The names in the text of the status bar, where there is little room. The tooltip and the panel have the full names. */
const STATUS_BAR_TITLES: Readonly<Record<Provider, string>> = { ...PROVIDER_TITLES, antigravity: 'Agy' };

/** Shown for a value that is unknown, or whose window was reset and not read again. */
export const UNKNOWN_TEXT = '—';
/** Put before a value older than the stale threshold. */
export const STALE_PREFIX = '~';

/** Whether the values of the state are older than the threshold. */
export function isStateStale(state: ProviderState, nowMs: number, staleAfterMs: number): boolean {
  return state.snapshot !== null && isStale(state.snapshot.observedAtMs, nowMs, staleAfterMs);
}

function percentText(window: UsageWindow | null, nowMs: number, stale: boolean, display: PercentDisplay): string {
  if (window === null) return UNKNOWN_TEXT;
  const percent = displayedPercent(describeWindow(window, nowMs), display);
  if (percent === null) return UNKNOWN_TEXT;
  return `${stale ? STALE_PREFIX : ''}${percent}%`;
}

export function providerStatusText(
  provider: Provider,
  state: ProviderState,
  nowMs: number,
  staleAfterMs: number,
  display: PercentDisplay = DEFAULT_PERCENT_DISPLAY,
): string {
  const stale = isStateStale(state, nowMs, staleAfterMs);
  const fiveHour = percentText(mainWindow(state, 'fiveHour'), nowMs, stale, display);
  const weekly = percentText(mainWindow(state, 'weekly'), nowMs, stale, display);
  return `${STATUS_BAR_TITLES[provider]}:[ ${fiveHour} / ${weekly} ]`;
}

/** The providers that are turned on, in the order shown. */
export function enabledProviders(view: UsageView): Provider[] {
  return PROVIDERS.filter((provider) => view.enabled[provider]);
}

export function statusBarText(
  view: UsageView,
  nowMs: number,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  providers: readonly Provider[] = enabledProviders(view),
  display: PercentDisplay = DEFAULT_PERCENT_DISPLAY,
): string {
  return providers
    .map((provider) => providerStatusText(provider, view.states[provider], nowMs, staleAfterMs, display))
    .join(' ');
}

/**
 * Escapes the characters that Markdown would read as formatting (and `$`, of a theme icon such as `$(warning)`), and
 * puts the text on one line.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>~$]/g, '\\$&');
}

/**
 * When the text of the status bar changes next without a new state: when a main window is reset (it then shows —) or
 * when the values become stale (~). Null when neither is ahead.
 */
export function nextTextChangeMs(
  view: UsageView,
  nowMs: number,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  providers: readonly Provider[] = enabledProviders(view),
): number | null {
  const times: number[] = [];
  for (const provider of providers) {
    const state = view.states[provider];
    if (state.snapshot === null) continue;
    times.push(state.snapshot.observedAtMs + staleAfterMs + 1);
    for (const kind of ['fiveHour', 'weekly'] as const) {
      const resetsAtMs = mainWindow(state, kind)?.resetsAtMs;
      if (resetsAtMs !== null && resetsAtMs !== undefined) times.push(resetsAtMs);
    }
  }
  const ahead = times.filter((time) => time > nowMs);
  return ahead.length === 0 ? null : Math.min(...ahead);
}

/** One line of a window, such as "5-hour limit: 22% used · Resets in 2h 15m (12/14 15:30)". */
export function windowLine(
  window: UsageWindow,
  nowMs: number,
  t: Translate,
  formatDateTime: (ms: number) => string,
  display: PercentDisplay = DEFAULT_PERCENT_DISPLAY,
): string {
  const label = windowLabel(window, t);
  const view = describeWindow(window, nowMs);
  if (view.status === 'awaitingRefresh' && window.resetsAtMs !== null) {
    return `${label}: ${t('Awaiting refresh')} · ${t('Reset at {0}', formatDateTime(window.resetsAtMs))}`;
  }
  const percent = displayedPercent(view, display);
  const value = percent === null ? t('Unknown') : percentMessage(percent, display, t);
  const reset =
    view.resetInMs === null || window.resetsAtMs === null
      ? ''
      : ` · ${t('Resets in {0}', formatDuration(view.resetInMs, t))} (${formatDateTime(window.resetsAtMs)})`;
  return `${label}: ${value}${reset}`;
}

function providerTooltip(
  provider: Provider,
  view: UsageView,
  nowMs: number,
  t: Translate,
  formatDateTime: (ms: number) => string,
  staleAfterMs: number,
  display: PercentDisplay,
): string {
  const state = view.states[provider];
  const heading = view.refreshing[provider]
    ? `**${PROVIDER_TITLES[provider]}** · ${escapeMarkdown(t('Refreshing…'))}`
    : `**${PROVIDER_TITLES[provider]}**`;
  const lines = displayWindows(provider, state).map(
    (window) => `- ${escapeMarkdown(windowLine(window, nowMs, t, formatDateTime, display))}`,
  );
  const observedAtMs = state.snapshot?.observedAtMs;
  const updated =
    observedAtMs === undefined
      ? t('Last updated: {0}', t('Not read yet'))
      : t('Last updated: {0}', formatRelative(observedAtMs, nowMs, t)) +
        (isStateStale(state, nowMs, staleAfterMs) ? ` · ${t('Stale')}` : '');
  const parts = [heading, lines.join('\n'), escapeMarkdown(updated)];
  for (const notice of providerNotices(provider, state, t, view.automatic)) {
    parts.push(`$(warning) **${escapeMarkdown(notice.label)}**: ${escapeMarkdown(notice.message)}`);
    if (notice.detail !== '') parts.push(escapeMarkdown(notice.detail));
  }
  return parts.join('\n\n');
}

function isAnyRefreshing(view: UsageView, providers: readonly Provider[]): boolean {
  return providers.some((provider) => view.refreshing[provider]);
}

/**
 * The icon put before the text while a refresh asked for by the user runs: a tooltip that is open may not show it. An
 * automatic refresh has none, so that the status bar does not move at every interval.
 */
export function refreshingIcon(view: UsageView, providers: readonly Provider[] = enabledProviders(view)): string {
  return !view.automatic && isAnyRefreshing(view, providers) ? '$(sync~spin) ' : '';
}

/**
 * The colors of a button. VS Code keeps the style of a `<span>` in a trusted tooltip only when it has exactly these
 * properties in this order, without spaces; `<button>` and padding are not allowed.
 */
const BUTTON_STYLE =
  'color:var(--vscode-button-foreground);background-color:var(--vscode-button-background);border-radius:4px;';

/**
 * Puts the text at the right end of the tooltip, in a line as high as a button. The height of the background of a
 * `<span>` comes from its font, so the line has the font of a heading, and `<sup><sub>` brings the text back to about the
 * normal size, in the middle of that height. The table keeps the line away from the rule above it.
 */
function actionLine(text: string, wrap: (content: string) => string = (content) => content): string {
  return `<table width="100%"><tr><td align="right">\n\n## ${wrap(`<sup><sub>${text}</sub></sup>`)}\n\n</td></tr></table>`;
}

/**
 * The last line of the tooltip: a link that looks like a button and runs the refresh command, or that a refresh is
 * running. The tooltip must support HTML and trust that command, and only that one.
 */
export function refreshButton(view: UsageView, t: Translate, command: string, providers: readonly Provider[] = enabledProviders(view)): string {
  return isAnyRefreshing(view, providers)
    ? actionLine(`$(sync~spin) ${escapeMarkdown(t('Refreshing…'))}`)
    : actionLine(
        `$(refresh) ${escapeMarkdown(t('Refresh'))}`,
        (content) => `[<span style="${BUTTON_STYLE}">&nbsp;&nbsp;${content}&nbsp;&nbsp;</span>](command:${command})`,
      );
}

/** The Markdown of the tooltip: every window with its reset date and time left, when it was read, and the errors. */
export function statusBarTooltip(
  view: UsageView,
  nowMs: number,
  t: Translate,
  formatDateTime: (ms: number) => string,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  providers: readonly Provider[] = enabledProviders(view),
  display: PercentDisplay = DEFAULT_PERCENT_DISPLAY,
): string {
  return providers
    .map((provider) => providerTooltip(provider, view, nowMs, t, formatDateTime, staleAfterMs, display))
    .join('\n\n---\n\n');
}
