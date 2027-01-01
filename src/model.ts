/**
 * The data shared by the providers, the cache and the views. Times are UTC epoch milliseconds; they
 * are turned into local time only when shown. Nothing here holds prompts, conversations, working directories, account
 * identifiers or tokens.
 */

export const PROVIDERS = ['claude', 'codex', 'antigravity'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const WINDOW_KINDS = ['fiveHour', 'weekly', 'other'] as const;
export type WindowKind = (typeof WINDOW_KINDS)[number];

/** The lengths of the main windows, in minutes. */
export const FIVE_HOUR_MINUTES = 300;
export const WEEKLY_MINUTES = 10_080;

/** The names of the providers, as shown and logged. */
export const PROVIDER_TITLES: Readonly<Record<Provider, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/**
 * A separate group of limits of a provider, such as a Codex limit other than the main `codex` limit, or the limits
 * of the Claude and GPT models of Antigravity. Its windows are kept apart from the main ones and never added to them.
 */
export type UsageBucket = {
  id: string;
  name: string | null;
};

/** One usage limit window, such as the 5-hour or the weekly limit. null means unknown, never 0. */
export type UsageWindow = {
  id: string;
  kind: WindowKind;
  /** null for the main limits of the provider, which are the ones shown first. */
  bucket: UsageBucket | null;
  durationMinutes: number | null;
  usedPercent: number | null;
  resetsAtMs: number | null;
};

export type UsageSnapshot = {
  schemaVersion: 1;
  /** An empty Antigravity cache entry replacing the previous limits after sign-out. */
  signedOut?: true;
  provider: Provider;
  windows: UsageWindow[];
  /** When this extension read the values. */
  observedAtMs: number;
  /** When the source says the values were produced, if it says so. */
  sourceUpdatedAtMs: number | null;
};

/**
 * - `ok`: read now. `cached`: read from the cache, not yet refreshed.
 * - `notConfigured`: the CLI cannot be used (not found, not runnable, a script shim, or no safe working directory). `unauthenticated`: not signed in, or the sign-in has expired.
 * - `unsupported`: signed in in a way that has no subscription limits (for example, a Codex API key), or a CLI
 *   version that is not known to read the limits safely (older than the verified version).
 * - `error`: the last refresh failed; the snapshot, if any, is the last one read.
 */
export type ProviderStatus = 'ok' | 'cached' | 'unknown' | 'notConfigured' | 'unauthenticated' | 'unsupported' | 'error';

/** A known failure that the views can explain in the user's display language. */
export type ProviderIssue =
  | 'claudeUnsupportedVersion'
  | 'claudeVersionRead'
  | 'claudeVerification'
  | 'claudeCommandError'
  | 'claudeAuthStatus'
  | 'claudeMissingReport'
  | 'claudeInvalidReport'
  | 'claudeBusy'
  | 'antigravityUnsupportedVersion'
  | 'antigravityVersionRead'
  | 'antigravityVerification'
  | 'antigravityReadFailed'
  | 'antigravityTimeout'
  | 'antigravityInvalidReport'
  | 'antigravityBusy'
  | 'cliStart'
  | 'cliNotFound'
  | 'cliSettingNotRunnable'
  | 'cliScriptShim'
  | 'noWorkDirectory'
  | 'codex-timeout'
  | 'codex-closed'
  | 'codex-protocol'
  | 'codex-rpcError';

export type ProviderState = {
  status: ProviderStatus;
  snapshot: UsageSnapshot | null;
  lastAttemptAtMs: number | null;
  /** Diagnostic for the output channel. */
  error?: string;
  issue?: ProviderIssue;
  /**
   * Set when reading the limits may have used them (Claude `/usage` was not handled as a local command, or `agy usage`
   * did not say that it used none): the automatic refresh stays stopped until the next refresh on demand.
   */
  autoRefreshStopped?: boolean;
};
