import type { UsageSnapshot, UsageWindow } from '../../model';
import { isRecord, parseJson, toBucketId, toEpochMsFromIso, toPercent } from '../../validation';

/*
 * Reads the output of `claude -p /usage --output-format stream-json --verbose` (one JSON value per line). Only the
 * structured values are read: `usage_report.rate_limits.limits` of the assistant message, a few members of the
 * `system:init` line and of the result. The text of `/usage` is never parsed, and the session ID, the working directory,
 * the paths and the other members are never copied.
 */

/** The oldest Claude Code CLI whose `-p /usage` was verified to be handled locally without using the limits. */
export const MIN_CLAUDE_VERSION: readonly [number, number, number] = [2, 1, 346];

const FIVE_HOUR_MINUTES = 300;
const WEEKLY_MINUTES = 10_080;
/** The limits of `/usage` that are the main 5-hour and weekly windows. */
const MAIN_KINDS: Readonly<Record<string, { kind: 'fiveHour' | 'weekly'; durationMinutes: number }>> = {
  session: { kind: 'fiveHour', durationMinutes: FIVE_HOUR_MINUTES },
  weekly_all: { kind: 'weekly', durationMinutes: WEEKLY_MINUTES },
};

/** The parts of the output this extension reads. */
export type UsageStream = {
  /** The `system:init` line, if any. */
  init: Record<string, unknown> | null;
  /** `usage_report` of the first assistant message that has one, or undefined. */
  usageReport: unknown;
  /** The `result` line, if any. */
  result: Record<string, unknown> | null;
  /** Lines that are not JSON objects. */
  unreadableLines: number;
};

export function parseUsageStream(stdout: string): UsageStream {
  const stream: UsageStream = { init: null, usageReport: undefined, result: null, unreadableLines: 0 };
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const message = parseJson(line);
    if (!isRecord(message)) {
      stream.unreadableLines++;
      continue;
    }
    if (message.type === 'system' && message.subtype === 'init') stream.init ??= message;
    else if (message.type === 'assistant' && stream.usageReport === undefined && message.usage_report !== undefined) {
      stream.usageReport = message.usage_report;
    } else if (message.type === 'result') stream.result ??= message;
  }
  return stream;
}

/**
 * Whether the run used none of the limits: the result says that `/usage` was handled as a local command
 * (`local_command: "usage"`), with no turn (`num_turns: 0`) and no cost (`total_cost_usd: 0`). Anything else,
 * including a missing result, is a failure: the reason names the member, never its value.
 */
export type LocalCommandCheck = { ok: true } | { ok: false; reason: string };

export function checkLocalCommand(result: Record<string, unknown> | null): LocalCommandCheck {
  if (result === null) return { ok: false, reason: 'no result' };
  if (result.local_command !== 'usage') return { ok: false, reason: 'local_command is not usage' };
  if (result.num_turns !== 0) return { ok: false, reason: 'num_turns is not 0' };
  if (result.total_cost_usd !== 0) return { ok: false, reason: 'total_cost_usd is not 0' };
  return { ok: true };
}

/**
 * The windows of `usage_report.rate_limits.limits`, or null when there are none that can be read as such (no
 * `rate_limits`, or `limits` is not an array).
 *
 * - `session` is the 5-hour window and `weekly_all` the weekly window. The first of each kind is used.
 * - Any other kind (such as a weekly limit of one model) is kept as a window of its own bucket. Its length is not
 *   guessed, so it is never taken for, or added to, the main windows.
 * - A percent outside 0 to 100 and a reset time that is not ISO 8601 with a time zone are unknown (null).
 */
export function parseRateLimits(usageReport: unknown): UsageWindow[] | null {
  if (!isRecord(usageReport) || !isRecord(usageReport.rate_limits)) return null;
  const { limits } = usageReport.rate_limits;
  if (!Array.isArray(limits)) return null;
  const seen = new Set<string>();
  const windows: UsageWindow[] = [];
  for (const limit of limits) {
    if (!isRecord(limit)) continue;
    const kind = toBucketId(limit.kind);
    if (kind === null || seen.has(kind)) continue;
    seen.add(kind);
    const main = Object.hasOwn(MAIN_KINDS, kind) ? MAIN_KINDS[kind] : undefined;
    windows.push({
      id: `claude:${kind}`,
      kind: main?.kind ?? 'other',
      bucket: main === undefined ? { id: kind, name: null } : null,
      durationMinutes: main?.durationMinutes ?? null,
      usedPercent: toPercent(limit.percent),
      resetsAtMs: toEpochMsFromIso(limit.resets_at),
    });
  }
  // The main windows first, as with Codex.
  return [...windows.filter((window) => window.bucket === null), ...windows.filter((window) => window.bucket !== null)];
}

/**
 * Why there is no usage report, from the `system:init` line:
 * - `unauthenticated`: not signed in (no API key and served by Anthropic).
 * - `unsupported`: an API key, or a cloud provider such as Amazon Bedrock, which has no subscription limits.
 * - `unknown`: the line is missing or cannot be read.
 */
export type MissingReportReason = 'unauthenticated' | 'unsupported' | 'unknown';

export function classifyMissingReport(init: Record<string, unknown> | null): MissingReportReason {
  if (init === null) return 'unknown';
  const { apiKeySource, served_by_anthropic: servedByAnthropic } = init;
  if (servedByAnthropic === false) return 'unsupported';
  if (typeof apiKeySource === 'string' && apiKeySource !== 'none') return 'unsupported';
  if (apiKeySource === 'none' && servedByAnthropic === true) return 'unauthenticated';
  return 'unknown';
}

export function toSnapshot(windows: UsageWindow[], observedAtMs: number): UsageSnapshot {
  return { schemaVersion: 1, provider: 'claude', windows, observedAtMs, sourceUpdatedAtMs: null };
}

/**
 * The version printed by `claude --version` (such as `2.1.346 (Claude Code)`), or null: the first line that starts with
 * one, so that a notice printed before it does not hide it.
 */
export function parseClaudeVersion(stdout: string): [number, number, number] | null {
  for (const line of stdout.split('\n')) {
    const match = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?=\s|$)/.exec(line.trim());
    if (match !== null) return [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  return null;
}

/** Whether the version is MIN_CLAUDE_VERSION or later. */
export function isVerifiedVersion(version: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== MIN_CLAUDE_VERSION[i]) return version[i] > MIN_CLAUDE_VERSION[i];
  }
  return true;
}
