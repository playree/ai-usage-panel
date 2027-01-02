import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, ProviderState, UsageWindow } from '../../src/model';
import type { UsageView } from '../../src/services/usageManager';
import { fillPlaceholders, type Translate } from '../../src/time';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const NOW = Date.UTC(2026, 11, 14, 6, 0);

export const ja = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'l10n', 'bundle.l10n.ja.json'), 'utf8'),
) as Record<string, string>;

/** Records the messages translated, to check that each has a Japanese entry. */
export function recordingTranslate(messages: Set<string>, bundle: Record<string, string> = {}): Translate {
  return (message, ...args) => {
    messages.add(message);
    return fillPlaceholders(bundle[message] ?? message, args);
  };
}

export function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: 'codex:primary',
    kind: 'fiveHour',
    bucket: null,
    durationMinutes: 300,
    usedPercent: 22,
    resetsAtMs: NOW + 2 * HOUR + 15 * MINUTE,
    ...overrides,
  };
}

export const FIVE_HOUR = usageWindow();
export const WEEKLY = usageWindow({
  id: 'codex:secondary',
  kind: 'weekly',
  durationMinutes: 10_080,
  usedPercent: 58,
  resetsAtMs: NOW + 3 * DAY + 12 * HOUR,
});

export function okState(windows: UsageWindow[], provider: Provider = 'codex', overrides: Partial<ProviderState> = {}): ProviderState {
  return {
    status: 'ok',
    snapshot: { schemaVersion: 1, provider, windows, observedAtMs: NOW - MINUTE, sourceUpdatedAtMs: null },
    lastAttemptAtMs: NOW - MINUTE,
    ...overrides,
  };
}

export const EMPTY: ProviderState = { status: 'unknown', snapshot: null, lastAttemptAtMs: null };

export function view(
  states: Partial<Record<Provider, ProviderState>>,
  refreshing: Partial<Record<Provider, boolean>> = {},
  enabled: Partial<Record<Provider, boolean>> = {},
  automatic = true,
): UsageView {
  return {
    states: { claude: states.claude ?? EMPTY, codex: states.codex ?? EMPTY, antigravity: states.antigravity ?? EMPTY },
    refreshing: {
      claude: refreshing.claude ?? false,
      codex: refreshing.codex ?? false,
      antigravity: refreshing.antigravity ?? false,
    },
    // As by default: Antigravity is shown only when turned on.
    enabled: { claude: enabled.claude ?? true, codex: enabled.codex ?? true, antigravity: enabled.antigravity ?? false },
    automatic,
  };
}
