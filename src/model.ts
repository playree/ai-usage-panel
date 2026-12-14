/**
 * The data shared by the Claude and Codex providers, the cache and the views. Times are UTC epoch milliseconds; they
 * are turned into local time only when shown. Nothing here holds prompts, conversations, working directories, account
 * identifiers or tokens.
 */

export const PROVIDERS = ['claude', 'codex'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const WINDOW_KINDS = ['fiveHour', 'weekly', 'other'] as const;
export type WindowKind = (typeof WINDOW_KINDS)[number];

/** One usage limit window, such as the 5-hour or the weekly limit. null means unknown, never 0. */
export type UsageWindow = {
  id: string;
  kind: WindowKind;
  durationMinutes: number | null;
  usedPercent: number | null;
  resetsAtMs: number | null;
};

export type UsageSnapshot = {
  schemaVersion: 1;
  provider: Provider;
  windows: UsageWindow[];
  /** When this extension read the values. */
  observedAtMs: number;
  /** When the source says the values were produced, if it says so. */
  sourceUpdatedAtMs: number | null;
};

export type ProviderStatus = 'ok' | 'cached' | 'unknown' | 'notConfigured' | 'unauthenticated' | 'error';

export type ProviderState = {
  status: ProviderStatus;
  snapshot: UsageSnapshot | null;
  lastAttemptAtMs: number | null;
  error?: string;
};
