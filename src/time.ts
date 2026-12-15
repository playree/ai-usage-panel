import type { UsageWindow } from './model';

/**
 * Translates an English message with {0}-style placeholders. The extension passes `vscode.l10n.t`, so this module does
 * not depend on the VS Code API; every message given to it has a Japanese entry in l10n/bundle.l10n.ja.json.
 */
export type Translate = (message: string, ...args: Array<string | number | boolean>) => string;

/** Fills {0}-style placeholders, as vscode.l10n.t does. */
export function fillPlaceholders(message: string, args: ReadonlyArray<string | number | boolean>): string {
  return message.replace(/\{(\d+)\}/g, (match, index: string) => (args[Number(index)] ?? match).toString());
}

/** The local date and time of a reset, such as "Mon, 12/14, 15:30", in the given language (or the default one). */
export function dateTimeFormatter(language: string): (ms: number) => string {
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat(language, options);
  } catch {
    format = new Intl.DateTimeFormat(undefined, options);
  }
  return (ms) => format.format(ms);
}

/** The values of a window that its status depends on. */
export type WindowValues = Pick<UsageWindow, 'usedPercent' | 'resetsAtMs'>;

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;

/** How old a snapshot may be before it is shown as stale. */
export const DEFAULT_STALE_AFTER_MS = 15 * MINUTE_MS;
export const MIN_STALE_AFTER_MINUTES = 1;
export const MAX_STALE_AFTER_MINUTES = 1440;

/** `aiUsagePanel.staleAfterMinutes` in milliseconds: the default when it is not a number, clamped otherwise. */
export function staleAfterMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_STALE_AFTER_MS;
  return Math.min(MAX_STALE_AFTER_MINUTES, Math.max(MIN_STALE_AFTER_MINUTES, value)) * MINUTE_MS;
}

/** The remaining percentage to show: 100 − used, rounded to a whole number from 0 to 100 (99.6% used → 0% left). */
export function remainingPercent(usedPercent: number | null): number | null {
  if (usedPercent === null) return null;
  return Math.min(100, Math.max(0, Math.round(100 - usedPercent)));
}

/** The remaining percentage from which a window is shown as `high`, and below which as `low`. */
const HIGH_REMAINING_PERCENT = 50;
const LOW_REMAINING_PERCENT = 20;

/** How much of a window is left, for the colour of its bar: 50% or more, 20% or more, or less than 20%. */
export type RemainingLevel = 'high' | 'medium' | 'low';

export function remainingLevel(remaining: number): RemainingLevel {
  if (remaining >= HIGH_REMAINING_PERCENT) return 'high';
  if (remaining >= LOW_REMAINING_PERCENT) return 'medium';
  return 'low';
}

/**
 * - `ok`: the used percentage is known and the window has not been reset yet.
 * - `awaitingRefresh`: the reset time has passed. The window is not assumed to be back at 100% until it is read again.
 * - `unknown`: the used percentage is unknown.
 */
export type WindowStatus = 'ok' | 'awaitingRefresh' | 'unknown';

export function windowStatus(window: WindowValues, nowMs: number): WindowStatus {
  if (window.resetsAtMs !== null && window.resetsAtMs <= nowMs) return 'awaitingRefresh';
  if (window.usedPercent === null) return 'unknown';
  return 'ok';
}

export type WindowView = {
  status: WindowStatus;
  /** null unless the status is ok. */
  remainingPercent: number | null;
  /** Time left until the reset; null when the reset time is unknown or has passed. */
  resetInMs: number | null;
};

export function describeWindow(window: WindowValues, nowMs: number): WindowView {
  const status = windowStatus(window, nowMs);
  return {
    status,
    remainingPercent: status === 'ok' ? remainingPercent(window.usedPercent) : null,
    resetInMs: status !== 'awaitingRefresh' && window.resetsAtMs !== null ? window.resetsAtMs - nowMs : null,
  };
}

/**
 * The time left until a reset, such as "2h 15m" or "3d 12h". It is rounded up to the minute, so it does not read 0m
 * while time is left.
 */
export function formatDuration(ms: number, t: Translate): string {
  const totalMinutes = Math.max(0, Math.ceil(ms / MINUTE_MS));
  const days = Math.floor(totalMinutes / DAY_MINUTES);
  const hours = Math.floor((totalMinutes % DAY_MINUTES) / HOUR_MINUTES);
  const minutes = totalMinutes % HOUR_MINUTES;
  if (days > 0) return t('{0}d {1}h', days, hours);
  if (hours > 0) return t('{0}h {1}m', hours, minutes);
  return t('{0}m', minutes);
}

/** How long ago a time was, such as "1m ago", rounded down. A time in the future (clock skew) reads "just now". */
export function formatRelative(pastMs: number, nowMs: number, t: Translate): string {
  const minutes = Math.floor((nowMs - pastMs) / MINUTE_MS);
  if (minutes < 1) return t('just now');
  if (minutes < HOUR_MINUTES) return t('{0}m ago', minutes);
  if (minutes < DAY_MINUTES) return t('{0}h ago', Math.floor(minutes / HOUR_MINUTES));
  return t('{0}d ago', Math.floor(minutes / DAY_MINUTES));
}

/** Whether a snapshot observed at observedAtMs is older than staleAfterMs. */
export function isStale(observedAtMs: number, nowMs: number, staleAfterMs: number = DEFAULT_STALE_AFTER_MS): boolean {
  return nowMs - observedAtMs > staleAfterMs;
}
