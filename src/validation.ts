import {
  FIVE_HOUR_MINUTES,
  PROVIDERS,
  WEEKLY_MINUTES,
  WINDOW_KINDS,
  type Provider,
  type UsageBucket,
  type UsageSnapshot,
  type UsageWindow,
  type WindowKind,
} from './model';

/*
 * Takes only the values this extension needs out of JSON that comes from outside (the CLIs and the cache file). A
 * value of the wrong type, missing or out of range becomes null: unknown stays unknown and is never read as 0. Nothing
 * here throws.
 */

/** The largest time a JavaScript Date can hold. */
const MAX_EPOCH_MS = 8.64e15;
const BUCKET_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BUCKET_NAME_LENGTH = 100;
const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A plain JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A used percentage from 0 to 100. Strings such as "50" are not accepted. */
export function toPercent(value: unknown): number | null {
  return isFiniteNumber(value) && value >= 0 && value <= 100 ? value : null;
}

/** A positive time in epoch milliseconds that a Date can hold. */
export function toEpochMs(value: unknown): number | null {
  return isFiniteNumber(value) && value > 0 && value <= MAX_EPOCH_MS ? value : null;
}

/** A positive time in epoch seconds (Codex `resetsAt`, Claude Code status line `resets_at`), as milliseconds. */
export function toEpochMsFromSeconds(value: unknown): number | null {
  const seconds = toEpochMs(value);
  return seconds === null ? null : toEpochMs(seconds * 1000);
}

/** An ISO 8601 date and time with an explicit time zone (Claude Code `/usage` `resets_at`, `agy usage` `reset_time`), as milliseconds. */
export function toEpochMsFromIso(value: unknown): number | null {
  const match = typeof value === 'string' ? ISO_DATE_TIME.exec(value) : null;
  if (match === null) return null;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  // Date.parse moves an impossible date such as February 30 to the next month instead of rejecting it.
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  return toEpochMs(Date.parse(value as string));
}

/** The length of a window in minutes. */
export function toDurationMinutes(value: unknown): number | null {
  return isFiniteNumber(value) && value > 0 ? value : null;
}

/** Decides the kind of a window by its length, not by its position (Codex primary / secondary). */
export function classifyWindow(durationMinutes: number | null): WindowKind {
  if (durationMinutes === FIVE_HOUR_MINUTES) return 'fiveHour';
  if (durationMinutes === WEEKLY_MINUTES) return 'weekly';
  return 'other';
}

/** The ID of a bucket of limits (Codex `limitId`): letters, digits, `.`, `_` and `-`, at most 64 characters. */
export function toBucketId(value: unknown): string | null {
  return typeof value === 'string' && BUCKET_ID.test(value) ? value : null;
}

/** The display name of a bucket (Codex `limitName`): a nonempty string without control characters, at most 100. */
export function toBucketName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name !== '' && name.length <= MAX_BUCKET_NAME_LENGTH && !/[\u0000-\u001f\u007f-\u009f]/.test(name) ? name : null;
}

/** A bucket, or null when it cannot be read. */
export function parseUsageBucket(value: unknown): UsageBucket | null {
  if (!isRecord(value)) return null;
  const id = toBucketId(value.id);
  return id === null ? null : { id, name: toBucketName(value.name) };
}

/** JSON.parse that returns undefined instead of throwing. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function toProvider(value: unknown): Provider | null {
  return PROVIDERS.find((provider) => provider === value) ?? null;
}

function toWindowKind(value: unknown): WindowKind | null {
  return WINDOW_KINDS.find((kind) => kind === value) ?? null;
}

function parseUsageWindow(value: unknown): UsageWindow | null {
  if (!isRecord(value)) return null;
  const { id } = value;
  if (typeof id !== 'string' || id === '' || toWindowKind(value.kind) === null) return null;
  // A missing bucket (a cache written before buckets were added) is the main limits. A bucket that cannot be read
  // drops the window instead, so that it is never shown as one of the main limits.
  const hasBucket = value.bucket !== undefined && value.bucket !== null;
  const bucket = hasBucket ? parseUsageBucket(value.bucket) : null;
  if (hasBucket && bucket === null) return null;
  const durationMinutes = toDurationMinutes(value.durationMinutes);
  return {
    id,
    kind: classifyWindow(durationMinutes),
    bucket,
    durationMinutes,
    usedPercent: toPercent(value.usedPercent),
    resetsAtMs: toEpochMs(value.resetsAtMs),
  };
}

/**
 * A UsageSnapshot (as saved in the cache), rebuilt from its known fields only so that no other key is kept. Windows
 * that cannot be read are dropped; a snapshot whose own fields cannot be read is null.
 */
export function parseUsageSnapshot(value: unknown): UsageSnapshot | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.windows)) return null;
  const provider = toProvider(value.provider);
  const observedAtMs = toEpochMs(value.observedAtMs);
  if (provider === null || observedAtMs === null) return null;
  return {
    schemaVersion: 1,
    provider,
    ...(provider === 'antigravity' && value.signedOut === true && value.windows.length === 0 ? { signedOut: true } : {}),
    windows: value.windows.map(parseUsageWindow).filter((window) => window !== null),
    observedAtMs,
    sourceUpdatedAtMs: toEpochMs(value.sourceUpdatedAtMs),
  };
}
