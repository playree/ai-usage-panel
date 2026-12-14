import type { ProviderState, UsageWindow } from './model';
import { describeWindow, formatDuration, type Translate } from './time';

/*
 * A one-line English summary of a provider state for the output channel, such as
 * "ok: 5-hour 98% left (resets in 2h 3m), weekly 98% left (resets in 6d 2h)". It holds only the values of the
 * snapshot, which hold no account identifiers.
 */

/** Fills {0}-style placeholders without translating: the log is in English. */
export const untranslated: Translate = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (match, index: string) => (args[Number(index)] ?? match).toString());

const KIND_LABELS = { fiveHour: '5-hour', weekly: 'weekly', other: 'other' } as const;

function label(window: UsageWindow): string {
  const kind = window.kind === 'other' && window.durationMinutes !== null ? `${window.durationMinutes}-minute` : KIND_LABELS[window.kind];
  return window.bucket === null ? kind : `${window.bucket.name ?? window.bucket.id} ${kind}`;
}

function describe(window: UsageWindow, nowMs: number): string {
  const view = describeWindow(window, nowMs);
  if (view.status === 'awaitingRefresh') return `${label(window)} reset, awaiting refresh`;
  const remaining = view.remainingPercent === null ? 'unknown' : `${view.remainingPercent}% left`;
  const reset = view.resetInMs === null ? '' : ` (resets in ${formatDuration(view.resetInMs, untranslated)})`;
  return `${label(window)} ${remaining}${reset}`;
}

export function summarizeState(state: ProviderState, nowMs: number): string {
  const windows = state.snapshot?.windows ?? [];
  const details = windows.map((window) => describe(window, nowMs)).join(', ');
  const error = state.error === undefined ? '' : ` [${state.error}]`;
  const stopped = state.autoRefreshStopped === true ? ' (automatic refresh stopped)' : '';
  const status = `${state.status}${error}${stopped}`;
  return details === '' ? status : `${status}: ${details}`;
}

/** What a summary says apart from the relative times, to log a state only when its values change. */
export function stateKey(state: ProviderState): string {
  const windows = (state.snapshot?.windows ?? []).map((window) => [
    window.id,
    window.kind,
    window.bucket?.id ?? null,
    window.bucket?.name ?? null,
    window.durationMinutes,
    window.usedPercent,
    window.resetsAtMs,
  ]);
  return JSON.stringify([state.status, state.error ?? null, state.autoRefreshStopped === true, windows]);
}
