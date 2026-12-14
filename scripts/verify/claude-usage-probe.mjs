#!/usr/bin/env node
// Verification only (AIUP-2): reads the Claude plan usage with the local `/usage` command of the Claude Code CLI.
//
// Usage:
//   node scripts/verify/claude-usage-probe.mjs [--claude <path>] [--cwd <dir>] [--timeout <seconds>] [--out <file>]
//
// Runs `claude -p /usage --output-format stream-json --verbose --no-session-persistence --safe-mode`
// without a shell (a shell such as Git Bash could turn `/usage` into a path, which would then be
// sent as a prompt). The summary shows whether /usage was handled locally after the run.
// --out creates a new raw capture file (it holds the session ID and local paths: keep it
// outside the repository and pass it through anonymize.mjs).
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve as resolvePath } from 'node:path';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--claude', '--cwd', '--timeout', '--out'].includes(arg)) throw new Error(`Unexpected argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    options[arg.slice(2)] = value;
    i++;
  }
  const timeout = Number(options.timeout ?? 30);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3600) throw new Error('--timeout must be a number from 1 to 3600');
  return { claude: options.claude ?? 'claude', cwd: options.cwd ?? tmpdir(), timeout, out: options.out };
}

const options = parseArgs(process.argv.slice(2));
// A relative path with a separator is resolved against the caller's directory, before cwd changes.
// A bare name such as `claude` is left to the PATH lookup.
const claude = basename(options.claude) === options.claude ? options.claude : resolvePath(options.claude);
const args = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode'];

/** @type {{ stdout: string, stderr: string, code: number | null, signal: string | null, error: string | null, timedOut: boolean }} */
const run = await new Promise((resolve) => {
  const child = spawn(claude, args, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  const finish = (/** @type {Omit<typeof run, 'stdout' | 'stderr' | 'timedOut'>} */ outcome) => {
    clearTimeout(timer);
    clearTimeout(killTimer);
    // Let go of the pipes, which a descendant of claude may still hold open.
    child.stdout.destroy();
    child.stderr.destroy();
    resolve({ stdout, stderr, timedOut, ...outcome });
  };
  // SIGTERM first, then SIGKILL, and stop waiting even if the pipes stay open.
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
    killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: null, signal: 'SIGKILL', error: 'timeout' });
    }, 5000);
  }, options.timeout * 1000);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.on('error', (error) => finish({ code: null, signal: null, error: String(error) }));
  child.on('close', (code, signal) => finish({ code, signal, error: null }));
});

/** @type {any[]} */
const messages = [];
const unparsable = [];
for (const line of run.stdout.split('\n')) {
  if (!line.trim()) continue;
  try {
    messages.push(JSON.parse(line));
  } catch {
    unparsable.push(line.length);
  }
}

const report = messages.find((message) => message.type === 'assistant' && message.usage_report)?.usage_report;
const result = messages.find((message) => message.type === 'result');
const summary = {
  claude,
  exit: { code: run.code, signal: run.signal, error: run.error, timedOut: run.timedOut },
  messageTypes: messages.map((message) => [message.type, message.subtype].filter(Boolean).join(':')),
  unparsableLines: unparsable.length,
  version: messages.find((message) => message.type === 'system' && message.subtype === 'init')?.claude_code_version ?? null,
  result: result
    ? {
        subtype: result.subtype,
        is_error: result.is_error,
        local_command: result.local_command,
        num_turns: result.num_turns,
        total_cost_usd: result.total_cost_usd,
        duration_api_ms: result.duration_api_ms,
      }
    : null,
  // True only when the CLI handled /usage itself, without a model request.
  consumedNothing: Boolean(
    result && result.local_command === 'usage' && result.num_turns === 0 && result.total_cost_usd === 0,
  ),
  rateLimits: report?.rate_limits ?? null,
};

if (options.out) writeFileSync(options.out, run.stdout, { mode: 0o600, flag: 'wx' });
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (
  run.code !== 0 || run.timedOut || result?.subtype !== 'success' || result.is_error !== false
  || !summary.consumedNothing || !summary.rateLimits
) {
  process.exitCode = 1;
}
