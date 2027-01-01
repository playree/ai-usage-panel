import { FIVE_HOUR_MINUTES, WEEKLY_MINUTES, type UsageBucket, type UsageSnapshot, type UsageWindow } from '../../model';
import { isRecord, parseJson, toBucketId, toBucketName, toEpochMsFromIso, toPercent } from '../../validation';
import { isVersionAtLeast, type CliVersion } from '../common';

/*
 * Reads the output of `agy usage --json` (one JSON object). Only the structured values are read: the buckets of
 * `command.data.groups` and the members that say whether the run used the limits. The text of `response` and the
 * descriptions are never parsed or copied.
 */

/** The oldest Antigravity CLI whose `usage --json` was verified to read the limits without using them. */
export const MIN_AGY_VERSION: CliVersion = [1, 6, 7];

/** The start of the bucket IDs of the Gemini models, which are the main limits. */
const MAIN_PREFIX = 'gemini';

const WINDOWS: Readonly<Record<string, { kind: 'fiveHour' | 'weekly'; durationMinutes: number }>> = {
  '5h': { kind: 'fiveHour', durationMinutes: FIVE_HOUR_MINUTES },
  weekly: { kind: 'weekly', durationMinutes: WEEKLY_MINUTES },
};

/** Times before this are not reset times: the CLI may send the zero time of its language or of Unix. */
const FIRST_RESET_MS = Date.UTC(1971, 0, 1);

/**
 * What a run printed:
 * - `none`: nothing, as when the CLI is not signed in or cannot connect.
 * - `unverified`: not the answer of the usage command, or one that took a turn or tokens. The reason names the member,
 *   never its value.
 * - `verified`: the answer of the usage command, which used no turn and no token.
 */
export type UsageOutput =
  | { kind: 'none' }
  | { kind: 'unverified'; reason: string }
  | { kind: 'verified'; succeeded: boolean; data: unknown };

/** The JSON object printed: all of the output, or the only line that is one (the other lines are notices). */
function findOutput(stdout: string): Record<string, unknown> | null {
  const whole = parseJson(stdout);
  if (whole !== undefined) return isRecord(whole) ? whole : null;
  const objects = stdout.split('\n').map(parseJson).filter(isRecord);
  return objects.length === 1 ? objects[0] : null;
}

export function parseUsageOutput(stdout: string): UsageOutput {
  if (stdout.trim() === '') return { kind: 'none' };
  const output = findOutput(stdout);
  if (output === null) return { kind: 'unverified', reason: 'the output is not a JSON object' };
  if (!isRecord(output.command) || output.command.name !== 'usage') {
    return { kind: 'unverified', reason: 'command.name is not usage' };
  }
  if (output.num_turns !== 0) return { kind: 'unverified', reason: 'num_turns is not 0' };
  if (!isRecord(output.usage) || output.usage.total_tokens !== 0) {
    return { kind: 'unverified', reason: 'usage.total_tokens is not 0' };
  }
  return { kind: 'verified', succeeded: output.status === 'SUCCESS', data: output.command.data };
}

/** The used percentage of a remaining fraction (0 to 1), without the noise of the subtraction. Unknown stays null. */
function toUsedPercent(remainingFraction: unknown): number | null {
  const remaining = typeof remainingFraction === 'number' ? toPercent(remainingFraction * 100) : null;
  return remaining === null ? null : Math.round((100 - remaining) * 1e6) / 1e6;
}

function toResetMs(value: unknown): number | null {
  const ms = toEpochMsFromIso(value);
  return ms === null || ms < FIRST_RESET_MS ? null : ms;
}

/**
 * The windows of `command.data.groups[].buckets[]`, or null when they cannot be read: no `groups`, or groups or buckets
 * of an unexpected form and none that can be read. It is empty when there are no buckets, as on a plan whose groups only hold information.
 *
 * - The 5-hour and weekly windows of the Gemini models (`gemini-5h`, `gemini-weekly`) are the main ones. Those of the
 *   other models (`3p-5h`, `3p-weekly`) are kept in a bucket of their own, named after their group.
 * - The kind is decided by `window`. The length of any other window is not guessed, and it is never a main one.
 * - A bucket that is turned off (`disabled`) is left out. A missing fraction or reset time is unknown (null).
 */
export function parseUsageData(data: unknown): UsageWindow[] | null {
  if (!isRecord(data) || !Array.isArray(data.groups)) return null;
  const seen = new Set<string>();
  const windows: UsageWindow[] = [];
  let unreadable = 0;
  for (const group of data.groups) {
    // A group without buckets only holds information.
    if (isRecord(group) && (group.buckets === undefined || group.buckets === null)) continue;
    if (!isRecord(group) || !Array.isArray(group.buckets)) {
      unreadable++;
      continue;
    }
    for (const item of group.buckets) {
      const id = isRecord(item) ? toBucketId(item.id) : null;
      if (!isRecord(item) || id === null) {
        unreadable++;
        continue;
      }
      if (item.disabled === true || seen.has(id)) continue;
      seen.add(id);
      const known = typeof item.window === 'string' && Object.hasOwn(WINDOWS, item.window) ? WINDOWS[item.window] : undefined;
      let bucket: UsageBucket | null;
      if (known === undefined) {
        bucket = { id, name: toBucketName(group.name) };
      } else {
        const models = id.endsWith(`-${item.window}`) ? id.slice(0, -`-${item.window}`.length) : id;
        bucket = models === MAIN_PREFIX ? null : { id: models === '' ? id : models, name: toBucketName(group.name) };
      }
      windows.push({
        id: `antigravity:${id}`,
        kind: known?.kind ?? 'other',
        bucket,
        durationMinutes: known?.durationMinutes ?? null,
        usedPercent: toUsedPercent(item.remaining_fraction),
        resetsAtMs: toResetMs(item.reset_time),
      });
    }
  }
  if (windows.length === 0 && unreadable > 0) return null;
  // The main windows first, and the 5-hour window of a group before its weekly one, as with the other providers.
  const rank = (window: UsageWindow): number => (window.bucket === null ? 0 : 1);
  const order = { fiveHour: 0, weekly: 1, other: 2 } as const;
  const groups = [...new Set(windows.map((window) => window.bucket?.id ?? null))];
  return windows.sort(
    (a, b) =>
      rank(a) - rank(b)
      || groups.indexOf(a.bucket?.id ?? null) - groups.indexOf(b.bucket?.id ?? null)
      || order[a.kind] - order[b.kind],
  );
}

/**
 * Whether `agy login --status` says that the CLI is not signed in. Its exit code alone does not tell: it is also 1 when
 * the sign-in could not be checked, for example without a network.
 */
export function isNotSignedIn(stderr: string, exitCode: number | null): boolean {
  return exitCode === 1 && /\bnot signed in\b/i.test(stderr);
}

export function toSnapshot(windows: UsageWindow[], observedAtMs: number): UsageSnapshot {
  return { schemaVersion: 1, provider: 'antigravity', windows, observedAtMs, sourceUpdatedAtMs: null };
}

/** The version printed by `agy --version` (such as `1.6.7`), ignoring notices on separate lines. */
export function parseAgyVersion(stdout: string): CliVersion | null {
  for (const line of stdout.split('\n')) {
    const match = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(line.trim());
    if (match !== null) return [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  return null;
}
