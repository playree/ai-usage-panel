import type { UsageBucket, UsageSnapshot, UsageWindow } from '../../model';
import {
  classifyWindow,
  isRecord,
  toBucketId,
  toBucketName,
  toDurationMinutes,
  toEpochMsFromSeconds,
  toPercent,
} from '../../validation';

/*
 * Turns the responses of `codex app-server` into the shared model. Only the rate limit values are read: the e-mail
 * address, the user and account IDs, `workspaceRouting` and the other members of the responses are never copied.
 */

/** The limit shown first. The other limits of `rateLimitsByLimitId` are kept as separate buckets. */
export const MAIN_LIMIT_ID = 'codex';

/**
 * The sign-in of `account/read`:
 * - `chatgpt`: a ChatGPT sign-in, which has subscription limits.
 * - `unauthenticated`: `account` is null.
 * - `unsupported`: another kind of sign-in, such as an API key, which has no subscription limits to show.
 * - `unknown`: the response cannot be read.
 */
export type CodexAccount = 'chatgpt' | 'unauthenticated' | 'unsupported' | 'unknown';

export function parseAccount(result: unknown): CodexAccount {
  if (!isRecord(result) || !('account' in result)) return 'unknown';
  const { account } = result;
  if (account === null) return 'unauthenticated';
  if (!isRecord(account) || typeof account.type !== 'string') return 'unknown';
  return account.type === 'chatgpt' ? 'chatgpt' : 'unsupported';
}

/** One window of a limit (`primary` or `secondary`), validated. null means unknown. */
export type CodexWindow = {
  usedPercent: number | null;
  durationMinutes: number | null;
  resetsAtMs: number | null;
};

export type CodexLimit = {
  id: string;
  name: string | null;
  primary: CodexWindow | null;
  secondary: CodexWindow | null;
};

/** The last known rate limits: the main limit and the other buckets, each kept on its own. */
export type CodexLimits = {
  main: CodexLimit | null;
  others: CodexLimit[];
};

const SLOTS = ['primary', 'secondary'] as const;

function parseWindow(value: unknown): CodexWindow | null {
  if (!isRecord(value)) return null;
  return {
    usedPercent: toPercent(value.usedPercent),
    durationMinutes: toDurationMinutes(value.windowDurationMins),
    resetsAtMs: toEpochMsFromSeconds(value.resetsAt),
  };
}

function parseLimit(value: unknown, bucketId?: string | null): CodexLimit | null {
  if (!isRecord(value)) return null;
  const id = bucketId === undefined ? (toBucketId(value.limitId) ?? MAIN_LIMIT_ID) : bucketId;
  if (id === null) return null;
  return {
    id,
    name: toBucketName(value.limitName),
    primary: parseWindow(value.primary),
    secondary: parseWindow(value.secondary),
  };
}

/** `rateLimits` as the main limit, when it is the `codex` limit or names none; otherwise null. */
function mainOfRateLimits(value: unknown): CodexLimit | null {
  if (!isRecord(value)) return null;
  const { limitId } = value;
  return limitId === undefined || limitId === null || limitId === MAIN_LIMIT_ID ? parseLimit(value, MAIN_LIMIT_ID) : null;
}

/**
 * In a multi-bucket response, only the `codex` bucket is the main limit. Older single-bucket responses use
 * `rateLimits`, which is also read for the main limit when the buckets have no `codex` one and it is the `codex` limit
 * (or names none). Returns null when the result cannot be read.
 */
export function parseRateLimits(result: unknown): CodexLimits | null {
  if (!isRecord(result)) return null;
  const byLimitId = result.rateLimitsByLimitId;
  if (!isRecord(byLimitId)) {
    const main = parseLimit(result.rateLimits);
    return main === null ? null : { main, others: [] };
  }
  const limits = Object.entries(byLimitId)
    .map(([key, value]) => parseLimit(value, toBucketId(key)))
    .filter((limit) => limit !== null);
  if (limits.length === 0) return null;
  const main = limits.find((limit) => limit.id === MAIN_LIMIT_ID) ?? mainOfRateLimits(result.rateLimits);
  const others: CodexLimit[] = [];
  for (const limit of limits) {
    if (limit.id !== main?.id && !others.some((other) => other.id === limit.id)) others.push(limit);
  }
  return { main, others };
}

function mergeWindow(previous: CodexWindow | null, update: unknown): CodexWindow | null {
  const next = parseWindow(update);
  if (next === null) return previous;
  if (previous === null) return next;
  return {
    usedPercent: next.usedPercent ?? previous.usedPercent,
    durationMinutes: next.durationMinutes ?? previous.durationMinutes,
    resetsAtMs: next.resetsAtMs ?? previous.resetsAtMs,
  };
}

function mergeLimit(previous: CodexLimit, update: Record<string, unknown>): CodexLimit {
  return {
    id: previous.id,
    name: toBucketName(update.limitName) ?? previous.name,
    primary: mergeWindow(previous.primary, update.primary),
    secondary: mergeWindow(previous.secondary, update.secondary),
  };
}

/**
 * Merges the params of an `account/rateLimits/updated` notification (`{ rateLimits: RateLimitSnapshot }`) into the
 * last known limits. The update is sparse: a missing or null value keeps the value it had. A notification without a
 * `limitId` updates the main limit. Returns null (nothing to merge into) before the first successful read, and the
 * previous limits when the notification cannot be read.
 */
export function mergeRateLimitsUpdate(previous: CodexLimits | null, params: unknown): CodexLimits | null {
  if (previous === null) return null;
  const update = isRecord(params) && isRecord(params.rateLimits) ? params.rateLimits : null;
  if (update === null) return previous;
  const hasLimitId = update.limitId !== undefined && update.limitId !== null;
  const limitId = hasLimitId ? toBucketId(update.limitId) : MAIN_LIMIT_ID;
  if (limitId === null) return previous;

  if (!hasLimitId || limitId === (previous.main?.id ?? MAIN_LIMIT_ID)) {
    const main = previous.main ?? { id: limitId, name: null, primary: null, secondary: null };
    return { main: mergeLimit(main, update), others: previous.others };
  }
  const index = previous.others.findIndex((limit) => limit.id === limitId);
  const others =
    index === -1
      ? [...previous.others, mergeLimit({ id: limitId, name: null, primary: null, secondary: null }, update)]
      : previous.others.map((limit, i) => (i === index ? mergeLimit(limit, update) : limit));
  return { main: previous.main, others };
}

function toWindows(limit: CodexLimit, bucket: UsageBucket | null): UsageWindow[] {
  return SLOTS.flatMap((slot) => {
    const window = limit[slot];
    if (window === null) return [];
    return [
      {
        id: `${limit.id}:${slot}`,
        // By the length of the window, never by primary / secondary.
        kind: classifyWindow(window.durationMinutes),
        bucket,
        durationMinutes: window.durationMinutes,
        usedPercent: window.usedPercent,
        resetsAtMs: window.resetsAtMs,
      },
    ];
  });
}

/** The snapshot to save and show. The windows of the main limit come first and have no bucket. */
export function toSnapshot(limits: CodexLimits, observedAtMs: number): UsageSnapshot {
  return {
    schemaVersion: 1,
    provider: 'codex',
    windows: [
      ...(limits.main === null ? [] : toWindows(limits.main, null)),
      ...limits.others.flatMap((limit) => toWindows(limit, { id: limit.id, name: limit.name })),
    ],
    observedAtMs,
    sourceUpdatedAtMs: null,
  };
}

/**
 * The version of the Codex CLI from the `initialize` response: the version after the first `/` of `userAgent`, such as
 * 0.172.0 of `ai-usage-panel/0.172.0 (Ubuntu 24.4.0; x86_64) …`. Only the version is kept, never the rest of the user
 * agent or `codexHome`. Null when it cannot be read.
 */
export function parseCodexVersion(result: unknown): string | null {
  if (!isRecord(result) || typeof result.userAgent !== 'string') return null;
  const match = /^[^\s/]+\/(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?)(?=[\s(]|$)/.exec(result.userAgent);
  return match?.[1] ?? null;
}
